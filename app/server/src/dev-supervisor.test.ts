import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

// Run the actual supervisor and its child invocation. The fixture entrypoint
// imports real config but never starts a server, opens user data, or calls providers.
async function probeDevChild(flag: string | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "pa-dev-supervisor-"));
  const src = join(dir, "app", "server", "src");
  const env = {
    HOME: dir,
    DATA_DIR: join(dir, "data"),
    ...(flag === undefined ? {} : { ASSISTANT_BACKGROUND_PR_SYNC: flag }),
  };
  try {
    mkdirSync(src, { recursive: true });
    mkdirSync(join(dir, "app", "shared"));
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    copyFileSync(
      new URL("./dev-supervisor.ts", import.meta.url),
      join(src, "dev-supervisor.ts"),
    );
    writeFileSync(
      join(src, "index.ts"),
      `import { BACKGROUND_PR_SYNC_ENABLED, BACKGROUND_FETCH_ENABLED, IS_PROD } from ${JSON.stringify(new URL("./config.ts", import.meta.url).href)};
console.log("CONFIG " + JSON.stringify({ pr: BACKGROUND_PR_SYNC_ENABLED, fetch: BACKGROUND_FETCH_ENABLED, prod: IS_PROD }));\n`,
    );
    // The pnpm script and sandbox both run the supervisor from app/server.
    const child = spawn(
      process.execPath,
      ["--import", "tsx", join(src, "dev-supervisor.ts")],
      {
        cwd: new URL("../", import.meta.url),
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    try {
      const output = await new Promise<string>((resolve, reject) => {
        let output = "";
        let errors = "";
        const timer = setTimeout(
          () => reject(new Error(`No dev child config:\n${output}\n${errors}`)),
          10_000,
        );
        child.once("close", () => {
          clearTimeout(timer);
          reject(
            new Error(
              `Dev supervisor exited without child config:\n${output}\n${errors}`,
            ),
          );
        });
        child.stderr.setEncoding("utf8").on("data", (text: string) => {
          errors += text;
        });
        child.stdout.setEncoding("utf8").on("data", (text: string) => {
          output += text;
          const json = /^CONFIG (.+)\n/m.exec(output)?.[1];
          if (json) {
            clearTimeout(timer);
            resolve(json);
          }
        });
      });
      return JSON.parse(output) as unknown;
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGTERM");
        await exited;
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.each([
  [undefined, true],
  ["0", false],
  ["1", true],
] as const)(
  "dev child PR sync with NODE_ENV unset and override %s",
  async (flag, enabled) => {
    assert.deepEqual(await probeDevChild(flag), {
      pr: enabled,
      fetch: false,
      prod: false,
    });
  },
);

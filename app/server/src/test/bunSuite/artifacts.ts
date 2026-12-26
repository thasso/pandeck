import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const lifecycleRunnerPath = fileURLToPath(
  new URL("./runner.ts", import.meta.url),
);

export function reportDirectory(): string {
  const dir = process.env.BUN_SUITE_REPORT_DIR;
  if (!dir)
    throw new Error(
      "BUN_SUITE_REPORT_DIR is required; run the Bun suite through its orchestrator",
    );
  return dir;
}

export function writeArtifact(name: string, value: unknown): void {
  const file = join(reportDirectory(), name);
  const temp = `${file}.tmp`;
  writeFileSync(temp, JSON.stringify(value));
  renameSync(temp, file);
}

export function readDispatch(): unknown {
  return JSON.parse(
    readFileSync(join(reportDirectory(), "dispatch.json"), "utf8"),
  );
}

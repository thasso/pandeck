import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const EXPECTED_VERSION = "4.1.11";

function packageVersion(file: string): string {
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  return typeof value === "object" &&
    value !== null &&
    "version" in value &&
    typeof value.version === "string"
    ? value.version
    : "unknown";
}

export function fixtureProbeVersions() {
  let vitest = "unavailable";
  let runner = "unavailable";
  try {
    const require = createRequire(import.meta.url);
    const vitestPackage = require.resolve("vitest/package.json");
    vitest = packageVersion(vitestPackage);
    runner = packageVersion(
      createRequire(vitestPackage).resolve("@vitest/runner/package.json"),
    );
  } catch {
    // The guard below reports both versions, including the unresolved package.
  }
  return { vitest, runner };
}

export function fixtureProbeVersionProblem(
  vitest: unknown,
  runner: unknown,
): string | undefined {
  if (vitest !== EXPECTED_VERSION || runner !== EXPECTED_VERSION) {
    return `Fixture registry probe requires Vitest and @vitest/runner ${EXPECTED_VERSION}; found Vitest ${String(vitest)} and @vitest/runner ${String(runner)}. A Vitest bump requires re-proving the registry probe on Node and Bun before updating this guard.`;
  }
  return undefined;
}

export function fixtureProbeConfigProblem(
  pool: unknown,
  isolate: unknown,
): string | undefined {
  if (pool !== "forks" || isolate !== true) {
    return `Fixture registry probe requires pool=forks and isolate=true; found pool=${String(pool)} and isolate=${String(isolate)}. Restore isolated forks before running this suite.`;
  }
  return undefined;
}

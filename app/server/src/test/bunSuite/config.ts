import { join } from "node:path";
import { defineConfig } from "vitest/config";
import { lifecycleRunnerPath, reportDirectory } from "./artifacts.ts";
import { BunSuiteReporter } from "./reporter.ts";
import { RecordingSequencer } from "./sequencer.ts";

// The fixture config uses these exact components, without importing the server setup.
export function bunSuiteInstrumentation() {
  return defineConfig({
    cacheDir: join(reportDirectory(), "vite-cache"),
    test: {
      reporters: [new BunSuiteReporter(), "default"],
      sequence: { sequencer: RecordingSequencer },
      runner: lifecycleRunnerPath,
      retry: 0,
    },
  });
}

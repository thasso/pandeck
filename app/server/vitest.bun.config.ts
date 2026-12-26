import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vitest/config";
import { bunSuiteInstrumentation } from "./src/test/bunSuite/config.ts";
import base from "./vitest.config.ts";

export default mergeConfig(
  base,
  mergeConfig(
    bunSuiteInstrumentation(),
    defineConfig({
      resolve: {
        alias: {
          "node:sqlite": fileURLToPath(
            new URL("../../scripts/bun-shims/node-sqlite.mjs", import.meta.url),
          ),
        },
      },
    }),
  ),
);

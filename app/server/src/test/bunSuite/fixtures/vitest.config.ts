import { fileURLToPath } from "node:url";
import base from "../../../../vitest.bun.config.ts";

// Only the script tests load this config. Use the same components and SQLite
// alias as the Bun suite, but never load the server's test setup or tests.
export default {
  ...base,
  test: {
    ...base.test,
    dir: import.meta.dirname,
    include:
      process.env.BUN_SUITE_TEST_SHARD_PAIR === "1"
        ? ["{ordinary,other}.fixture.ts"]
        : ["*.fixture.ts"],
    isolate: process.env.BUN_SUITE_TEST_NO_ISOLATE !== "1",
    setupFiles:
      process.env.BUN_SUITE_TEST_SETUP_FILE === "1"
        ? [fileURLToPath(new URL("./setupFile.ts", import.meta.url))]
        : [],
    provide: { suppliedNumber: 23 },
  },
};

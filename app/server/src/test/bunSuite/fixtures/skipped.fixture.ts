import { test } from "vitest";

// A reporter control, never discovered by the server's *.test.ts suite.
test("manifest entry is skipped", { skip: true }, () => {
  throw new Error("skip control handler was reached");
});

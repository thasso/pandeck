import assert from "node:assert/strict";
import { describe, test, type TestAPI } from "vitest";

const global = test as TestAPI<{ global: number }>;
global.override({
  global: () => {
    throw new Error("top-level override setup failed");
  },
});
global("top-level API override", ({ global }) => {
  assert.equal(global, 5);
});

const overwritten = test.extend("overwritten", 1);
describe("builder override", () => {
  overwritten.override("overwritten", () => {
    throw new Error("builder override setup failed");
  });
  overwritten("overrides existing fixture", ({ overwritten }) => {
    assert.equal(overwritten, 7);
  });
});

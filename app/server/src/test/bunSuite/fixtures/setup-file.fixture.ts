import assert from "node:assert/strict";
import { test, type TestAPI } from "vitest";

const fromSetup = test as TestAPI<{ resource: number }>;
fromSetup("registration introduced by a setup file", ({ resource }) => {
  assert.equal(resource, 5);
});

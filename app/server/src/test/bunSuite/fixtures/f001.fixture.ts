import assert from "node:assert/strict";
import { test } from "vitest";

const withResource = test.extend("resource", (): number => {
  throw new Error("fixture setup failed before handler");
});
withResource("F001 fixture setup failure", ({ resource }) => {
  assert.equal(resource, 1);
  throw new Error("handler was reached");
});

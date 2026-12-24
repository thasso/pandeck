import assert from "node:assert/strict";
import { describe, test, type TestAPI } from "vitest";

// The runtime permits adding registrations on the root API via override.
// A type-only view lets the controls request those dynamically added values.
const scoped = test as TestAPI<{ introduced: number; scopedOnly: number }>;

describe("scoped object override", () => {
  scoped.override({
    introduced: () => {
      throw new Error("object override setup failed");
    },
  });
  describe("nested suite", () => {
    scoped("inherits override", ({ introduced }) => {
      assert.equal(introduced, 5);
    });
  });
});

describe("scoped alias", () => {
  scoped.scoped({
    scopedOnly: () => {
      throw new Error("scoped setup failed");
    },
  });
  scoped("deprecated scoped registers fixtures", ({ scopedOnly }) => {
    assert.equal(scopedOnly, 7);
  });
});

test("plain failure outside both overrides", () => {
  throw new Error("plain body outside overrides reached");
});

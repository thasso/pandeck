import assert from "node:assert/strict";
import { beforeEach, describe, test, type TestAPI } from "vitest";

test("earlier body failure without fixtures", () => {
  throw new Error("early handler reached");
});

const late = test as TestAPI<{ fromHook: number }>;
describe("late registration", () => {
  beforeEach(() => {
    late.override({
      fromHook: () => {
        throw new Error("late fixture setup failed");
      },
    });
  });
  late("registration introduced by beforeEach", ({ fromHook }) => {
    assert.equal(fromHook, 5);
  });
});

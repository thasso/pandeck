import { test } from "vitest";

test("other file body failure", () => {
  throw new Error("other handler reached");
});

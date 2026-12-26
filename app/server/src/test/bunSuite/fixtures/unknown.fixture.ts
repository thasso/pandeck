import { afterEach, beforeEach, test, vi } from "vitest";

const realSymbols = Object.getOwnPropertySymbols;
beforeEach(() => {
  vi.spyOn(Object, "getOwnPropertySymbols").mockImplementation(
    (value: object) => (value === test ? [] : realSymbols(value)),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

test("unrecognized fixture registry proof", () => {
  throw new Error("handler ran with unrecognized registry shape");
});

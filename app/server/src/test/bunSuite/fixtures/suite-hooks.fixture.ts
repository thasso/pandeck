import { afterAll, beforeAll, describe, expect, test } from "vitest";

describe("outer", () => {
  describe("afterAll failure", () => {
    afterAll(() => {
      throw new Error("nested afterAll control");
    });
    test("body passes", () => {
      expect(true).toBe(true);
    });
  });

  describe("beforeAll failure", () => {
    beforeAll(() => {
      throw new Error("nested beforeAll control");
    });
    test("body never runs", () => {
      throw new Error("handler was reached");
    });
  });
});

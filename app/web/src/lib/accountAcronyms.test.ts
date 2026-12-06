import { describe, expect, it } from "vitest";
import { accountAcronyms } from "./accountAcronyms.ts";

const claude = (id: string, name: string) => ({ id, name, provider: "claude" });
const openai = (id: string, name: string) => ({
  id,
  name,
  provider: "openai-codex",
});

describe("accountAcronyms", () => {
  it("labels nothing when each provider has one account", () => {
    expect(
      accountAcronyms([claude("a", "Default"), openai("b", "Work")]).size,
    ).toBe(0);
  });

  it("uses up to two initials for same-provider accounts", () => {
    const labels = accountAcronyms([
      claude("a", "Default"),
      claude("b", "Private account"),
      claude("c", "thasso@example.com"),
      openai("d", "Default"),
    ]);
    expect(Object.fromEntries(labels)).toEqual({ a: "D", b: "PA", c: "TE" });
  });

  it("falls back to leading letters, then numbers, on a collision", () => {
    expect(
      Object.fromEntries(
        accountAcronyms([
          claude("a", "Work"),
          claude("b", "Web"),
          claude("c", "Default"),
        ]),
      ),
    ).toEqual({ a: "Wo", b: "We", c: "D" });
    expect(
      Object.fromEntries(
        accountAcronyms([claude("a", "Work"), claude("b", "work")]),
      ),
    ).toEqual({ a: "Wo1", b: "Wo2" });
  });
});

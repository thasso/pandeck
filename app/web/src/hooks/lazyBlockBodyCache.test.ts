import { describe, expect, it } from "vitest";
import { LazyBlockBodyCache } from "./lazyBlockBodyCache.ts";

// Four accounted bytes per UTF-16 code unit. Use a surrogate pair to pin the
// Unicode measure, independent of how the engine stores an individual string.
const BOUNDARY = "💡".repeat(1024 * 1024);

function accountingBody(mib: number): string {
  return "x".repeat((mib * 1024 * 1024) / 4);
}

describe("durable block body cache", () => {
  it("admits exactly 8 MiB but skips an oversized reply without evicting others", () => {
    const cache = new LazyBlockBodyCache();
    cache.set("exact", BOUNDARY);
    expect(cache.get("exact")?.content).toBe(BOUNDARY);
    cache.set("too big", BOUNDARY + "x");
    expect(cache.get("too big")).toBeUndefined();
    expect(cache.has("exact")).toBe(true);
    // Even a small positive charge requires room when the byte budget is full.
    cache.set("null", null);
    expect(cache.has("exact")).toBe(false);
    expect(cache.get("null")?.content).toBeNull();
  });

  it("evicts the least recently read entry, ignoring presence checks", () => {
    const cache = new LazyBlockBodyCache();
    const body = accountingBody(3);
    cache.set("used", body);
    cache.set("checked", body);
    expect(cache.get("used")?.content).toBe(body);
    expect(cache.has("checked")).toBe(true);
    cache.set("arriving", body);
    expect(cache.has("used")).toBe(true);
    expect(cache.has("checked")).toBe(false);
    expect(cache.has("arriving")).toBe(true);
  });

  it("recharges replacements and drops an old value if its replacement cannot fit", () => {
    const cache = new LazyBlockBodyCache();
    cache.set("replace", accountingBody(6));
    cache.set("other", accountingBody(2));
    cache.set("replace", false);
    cache.set("new", accountingBody(5));
    expect(cache.get("replace")?.content).toBe(false);
    expect(cache.has("other")).toBe(true);
    expect(cache.has("new")).toBe(true);
    cache.set("replace", BOUNDARY + "x");
    expect(cache.has("replace")).toBe(false);
    expect(cache.has("other")).toBe(true);
    expect(cache.has("new")).toBe(true);
  });

  it("charges nested tool input alongside thinking, tool output and card payloads", () => {
    const cache = new LazyBlockBodyCache();
    cache.set("thinking", accountingBody(2));
    cache.set("toolOutput", accountingBody(2));
    const input = { args: [false, null, 0, "", { "🔑": accountingBody(3) }] };
    cache.set("toolInput", input);
    expect(cache.get("toolInput")?.content).toBe(input);
    const card = JSON.stringify({ title: accountingBody(1) });
    cache.set("toolCardPayload", card);
    expect(cache.has("thinking")).toBe(false);
    expect(cache.has("toolOutput")).toBe(true);
    expect(cache.get("toolCardPayload")?.content).toBe(card);

    cache.set("nested oversized", { wrapped: [BOUNDARY] });
    expect(cache.has("nested oversized")).toBe(false);
    expect(cache.has("toolInput")).toBe(true);
    cache.set("oversized key", { [BOUNDARY]: "" });
    expect(cache.has("oversized key")).toBe(false);
  });

  it("bounds even empty or tiny entries and distinguishes falsey hits from misses", () => {
    const cache = new LazyBlockBodyCache();
    cache.set("false", false);
    cache.set("zero", 0);
    cache.set("null", null);
    expect(cache.get("false")?.content).toBe(false);
    expect(cache.get("zero")?.content).toBe(0);
    expect(cache.get("null")?.content).toBeNull();
    for (let i = 0; i < 1024; i++) cache.set(`empty-${i}`, "");
    expect(cache.get("empty-0")?.content).toBe("");
    cache.set("one more", "");
    expect(cache.has("false")).toBe(false);
    expect(cache.has("zero")).toBe(false);
    expect(cache.has("null")).toBe(false);
    expect(cache.has("empty-1")).toBe(false);
    expect(cache.has("empty-2")).toBe(true);
    expect(cache.has("empty-0")).toBe(true);
  });

  it("skips malformed or excessively deep inputs without affecting other entries", () => {
    const cache = new LazyBlockBodyCache();
    cache.set("keep", "useful");
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    cache.set("cycle", cycle);
    cache.set("throws", {
      get value() {
        throw new Error("not parsed JSON");
      },
    });
    cache.set("bigint", { value: 1n });
    expect(cache.has("cycle")).toBe(false);
    expect(cache.has("throws")).toBe(false);
    expect(cache.has("bigint")).toBe(false);
    expect(cache.has("keep")).toBe(true);
  });
});

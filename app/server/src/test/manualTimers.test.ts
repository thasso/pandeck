import assert from "node:assert/strict";
import { test } from "vitest";
import { manualTimers } from "./manualTimers.ts";

test("manual timers run at their deadlines, in arm order for a tie", () => {
  const timers = manualTimers();
  const fired: string[] = [];
  timers.setTimeout(() => fired.push("last"), 20);
  timers.setTimeout(() => fired.push("first"), 10);
  timers.setTimeout(() => fired.push("second"), 10);
  timers.advance(9);
  assert.deepEqual(fired, []);
  timers.advance(1);
  assert.deepEqual(fired, ["first", "second"]);
  timers.advance(10);
  assert.deepEqual(fired, ["first", "second", "last"]);
  assert.deepEqual(timers.pending(), []);
});

test("manual timers clear by unique, truthy handles", () => {
  const timers = manualTimers();
  const fired: string[] = [];
  const cleared = timers.setTimeout(() => fired.push("cleared"), 1);
  const kept = timers.setTimeout(() => fired.push("kept"), 1);
  assert.ok(cleared && kept);
  assert.notEqual(cleared, kept);
  timers.clearTimeout(cleared);
  assert.deepEqual(timers.pending(), [{ handle: kept, ms: 1, due: 1 }]);
  timers.advance(1);
  assert.deepEqual(fired, ["kept"]);
});

test("manual timers run recursively armed callbacks due within the same advance", () => {
  const timers = manualTimers();
  const fired: string[] = [];
  timers.setTimeout(() => {
    fired.push("parent");
    timers.setTimeout(() => fired.push("child"), 3);
    timers.setTimeout(() => fired.push("later"), 4);
  }, 5);
  timers.advance(8);
  assert.deepEqual(fired, ["parent", "child"]);
  assert.deepEqual(
    timers.pending().map(({ due }) => due),
    [9],
  );
  timers.advance(1);
  assert.deepEqual(fired, ["parent", "child", "later"]);
});

test("manual timers reject an unexpected deadline before calling it", () => {
  const timers = manualTimers();
  const handle = timers.setTimeout(() => assert.fail("callback ran"), 1);
  assert.throws(() => timers.advance(1, []), /unexpected timer due/);
  assert.deepEqual(timers.pending(), [{ handle, ms: 1, due: 1 }]);
});

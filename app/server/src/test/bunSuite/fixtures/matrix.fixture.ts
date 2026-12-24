import assert from "node:assert/strict";
import { describe, it, test } from "vitest";

function setupFailure(name: string) {
  return (): number => {
    throw new Error(`${name} fixture setup failed`);
  };
}

const legacy = it.extend<{ resource: number }>({
  resource: ({ task }, use) => {
    assert.equal(task.type, "test");
    assert.equal(typeof use, "function");
    return Promise.reject(new Error("legacy object/use fixture setup failed"));
  },
});
legacy.for([3])("object/use fixture in for row %#", (row, { resource }) => {
  assert.equal(resource, row);
  throw new Error("handler was reached");
});

const auto = test.extend<{ resource: number }>({
  resource: [
    () => Promise.reject(new Error("auto tuple fixture setup failed")),
    { auto: true },
  ],
});
auto.each([3])("auto fixture in each row %i", (value) => {
  assert.equal(value, 3);
  throw new Error("handler was reached");
});

const file = test.extend(
  "resource",
  { scope: "file" },
  setupFailure("file scope"),
);
file("builder file scope", ({ resource }) => {
  assert.equal(resource, 1);
});

const worker = test.extend<{ $worker: { resource: number } }>({
  resource: [
    () => Promise.reject(new Error("worker scope fixture setup failed")),
    { scope: "worker" },
  ],
});
worker("object worker scope", ({ resource }) => {
  assert.equal(resource, 1);
});

const chains = test
  .extend("ancestor", { scope: "worker" }, setupFailure("worker dependency"))
  .extend("descendant", { scope: "file" }, ({ ancestor }) => ancestor + 1);
chains("transitive scope dependency", ({ descendant }) => {
  assert.equal(descendant, 2);
});

const injected = test.extend("suppliedNumber", { injected: true }, 0);
injected("config-injected fixture", ({ suppliedNumber }) => {
  assert.equal(suppliedNumber, 23);
  throw new Error("injected value handler reached");
});

const constant = test.extend("constant", 42);
constant("builder constant fixture", ({ constant }) => {
  assert.equal(constant, 42);
  throw new Error("constant value handler reached");
});
constant("declared fixture unused by body", () => {
  throw new Error("unused fixture handler reached");
});

const cleanup = test.extend("resource", ({ task }, { onCleanup }) => {
  assert.equal(task.type, "test");
  onCleanup(() => {
    throw new Error("fixture cleanup failed");
  });
  return 42;
});
cleanup("fixture cleanup appends its error", ({ resource }) => {
  assert.equal(resource, 42);
  throw new Error("handler failed before fixture cleanup");
});

describe("fixture-free sibling", () => {
  test("plain handler in fixture-declaring file", () => {
    throw new Error("plain sibling handler reached");
  });
});
